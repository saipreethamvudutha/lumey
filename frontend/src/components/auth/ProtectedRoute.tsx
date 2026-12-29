import { Navigate, Outlet } from 'react-router-dom';
import { useAuthStore } from '@/stores/authStore';
import { getDefaultRoute } from '@/lib/constants';

interface ProtectedRouteProps {
  roles?: string[];
  permissions?: string[];
  requireAllPermissions?: boolean;
}

export function ProtectedRoute({ roles, permissions, requireAllPermissions = false }: ProtectedRouteProps) {
  const { user, permissions: grantedPermissions, isAuthenticated, isLoading, reconnecting } = useAuthStore();

  if (isLoading) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3" role="status">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-600" />
        <p className="text-sm text-content-secondary">{reconnecting ? 'Reconnecting to Lumey…' : <span className="sr-only">Loading</span>}</p>
      </div>
    );
  }

  if (!isAuthenticated || !user) {
    return <Navigate to="/login" replace />;
  }

  if (roles && !roles.includes(user.role)) {
    const correctPath = getDefaultRoute(user.role, grantedPermissions);
    return <Navigate to={correctPath} replace />;
  }

  if (permissions?.length) {
    const hasRequiredPermissions = requireAllPermissions
      ? permissions.every((permission) => grantedPermissions.includes(permission))
      : permissions.some((permission) => grantedPermissions.includes(permission));

    if (!hasRequiredPermissions) {
      const correctPath = getDefaultRoute(user.role, grantedPermissions);
      return <Navigate to={correctPath} replace />;
    }
  }

  return <Outlet />;
}
